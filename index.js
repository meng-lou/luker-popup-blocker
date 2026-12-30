// SPDX-License-Identifier: MIT
// luker-popup-blocker — 屏蔽 Luker 页面内各类弹窗的可配置扩展
// 顶层即生效：清掉启动阶段的提示通知，并挂上各类拦截钩子。

const NS = 'luker-popup-blocker';
const VERSION = '1.1.0';

const DEFAULTS = Object.freeze({
    enabled: true,
    onlyAuto: true, // 只拦自动弹出的；用户点击触发的确认框 / 面板放行
    toast: true,
    popup: true,
    popupAction: 'cancel', // cancel | confirm | reject
    native: true,
    dialogs: true,
    appWindows: false,
    windowOpen: false,
    whitelist: '',
});

const BOOLEAN_KEYS = ['enabled', 'onlyAuto', 'toast', 'popup', 'native', 'dialogs', 'appWindows', 'windowOpen'];
// 用户真实操作后的一小段时间内出现的弹窗视为“用户主动触发”，只拦模式下一律放行。
const GESTURE_WINDOW_MS = 2500;
const GESTURE_EVENTS = ['pointerdown', 'mousedown', 'touchstart', 'keydown', 'click'];
const POPUP_ACTIONS = ['cancel', 'confirm', 'reject'];

const TOAST_METHODS = ['info', 'success', 'warning', 'error'];
const DIALOG_CLOSE_SELECTOR = [
    '.popup-button-close',
    '[data-act="close"]',
    '.wn-dialog__close',
    '[aria-label="Close"]',
    '.lw-onb-dialog__close',
].join(',');

function getContext() {
    return globalThis.Luker?.getContext?.() ?? globalThis.SillyTavern?.getContext?.();
}

function normalizeConfig(raw) {
    const cfg = { ...DEFAULTS };
    if (!raw || typeof raw !== 'object') return cfg;
    for (const key of BOOLEAN_KEYS) {
        if (typeof raw[key] === 'boolean') cfg[key] = raw[key];
    }
    if (POPUP_ACTIONS.includes(raw.popupAction)) cfg.popupAction = raw.popupAction;
    if (typeof raw.whitelist === 'string') cfg.whitelist = raw.whitelist;
    return cfg;
}

let cfg = { ...DEFAULTS };
let running = false;
let started = false;

const cleanups = [];
const pendingTimers = new Set();
const pendingDialogs = new WeakSet();
const dismissedDialogs = new WeakSet();
const state = { count: 0, records: [] };

let lastGestureAt = 0;
function noteGesture(event) {
    if (event?.isTrusted) lastGestureAt = Date.now();
}
/** 仅在“只拦自动弹窗”模式下，把紧跟在真实点击/按键后的弹窗当成用户主动打开。 */
function userInitiated() {
    return cfg.onlyAuto && lastGestureAt > 0 && Date.now() - lastGestureAt <= GESTURE_WINDOW_MS;
}

let styleEl = null;
let panel = null;
let panelRetries = 0;
let statusEl = null;
let observer = null;
let toastrRef = null;
const controls = {};

function active() {
    return running && cfg.enabled;
}

function clip(text, max = 160) {
    const value = String(text ?? '').replace(/\s+/g, ' ').trim();
    return value.length > max ? `${value.slice(0, max)}…` : value;
}

function stripTags(html) {
    return String(html)
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ');
}

function textOf(value) {
    if (value == null) return '';
    if (typeof value === 'string') return stripTags(value);
    if (typeof value !== 'object') return '';
    if (value.jquery || (typeof value.text === 'function' && typeof value.length === 'number' && value.nodeType === undefined)) {
        try {
            return String(value.text());
        } catch {
            return '';
        }
    }
    if (value.nodeType === 1) {
        return String(value.innerText || value.textContent || '');
    }
    if (typeof value.length === 'number' && value[0]?.nodeType === 1) {
        return textOf(value[0]);
    }
    return '';
}

function whitelisted(text) {
    const haystack = String(text || '').toLowerCase();
    if (!haystack) return false;
    const keys = String(cfg.whitelist || '')
        .split(/[\n,，;；]+/)
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean);
    return keys.some((key) => haystack.includes(key));
}

function schedule(fn, ms) {
    const id = globalThis.setTimeout(() => {
        pendingTimers.delete(id);
        if (!running) return;
        try {
            fn();
        } catch (err) {
            console.warn('[弹窗屏蔽]', err);
        }
    }, ms);
    pendingTimers.add(id);
    return id;
}

function note(type, text) {
    state.count++;
    state.records.unshift({ type, text: clip(text, 200), at: Date.now() });
    if (state.records.length > 20) state.records.length = 20;
    refreshStatus();
}

/* ------------------------------------------------------------------ */
/* 设置                                                                 */
/* ------------------------------------------------------------------ */

function readConfig() {
    return normalizeConfig(getContext()?.extensionSettings?.[NS]);
}

function saveConfig(next) {
    cfg = normalizeConfig(next);
    const ctx = getContext();
    if (!ctx?.extensionSettings) return;
    ctx.extensionSettings[NS] = { ...cfg };
    try {
        ctx.saveSettingsDebounced?.();
    } catch (err) {
        console.warn('[弹窗屏蔽] 保存设置失败', err);
    }
}

function commit(patch) {
    saveConfig({ ...cfg, ...patch });
    applyConfig();
}

function applyConfig() {
    if (styleEl) styleEl.disabled = !(active() && cfg.toast);
    syncControls();
    refreshStatus();
}

/* ------------------------------------------------------------------ */
/* 1. 提示通知 toast                                                     */
/* ------------------------------------------------------------------ */

async function installToast() {
    let toastr = globalThis.toastr;
    if (!toastr) {
        try {
            const mod = await import('/scripts/luker-toast.js');
            toastr = mod?.toastr ?? globalThis.toastr;
        } catch (err) {
            console.warn('[弹窗屏蔽] 无法加载 luker-toast.js，提示通知改为仅样式隐藏', err);
        }
    }
    toastrRef = toastr || null;
    if (!toastr) return;

    for (const method of TOAST_METHODS) {
        const orig = toastr[method];
        if (typeof orig !== 'function') continue;
        const patched = function patchedToast(message, title, optionsOverride) {
            if (active() && cfg.toast) {
                const text = [textOf(message), textOf(title)].filter(Boolean).join(' ');
                if (!whitelisted(text)) {
                    note('toast', text || '(空)');
                    return undefined;
                }
            }
            return orig.apply(this, arguments);
        };
        try {
            toastr[method] = patched;
            cleanups.push(() => {
                try {
                    toastr[method] = orig;
                } catch { /* ignore */ }
            });
        } catch (err) {
            console.warn('[弹窗屏蔽] 无法接管 toastr.' + method, err);
        }
    }

    if (active() && cfg.toast) {
        try {
            toastr.clear?.();
        } catch { /* ignore */ }
    }
}

/* ------------------------------------------------------------------ */
/* 2. 原生 alert / confirm / prompt                                     */
/* ------------------------------------------------------------------ */

function installNative() {
    const w = globalThis;

    if (typeof w.alert === 'function') {
        const orig = w.alert;
        w.alert = function patchedAlert(message) {
            if (active() && cfg.native && !userInitiated()) {
                const text = textOf(message);
                if (!whitelisted(text)) {
                    note('alert', text || '(空)');
                    return undefined;
                }
            }
            return orig.apply(this, arguments);
        };
        cleanups.push(() => {
            w.alert = orig;
        });
    }

    if (typeof w.confirm === 'function') {
        const orig = w.confirm;
        w.confirm = function patchedConfirm(message) {
            if (active() && cfg.native && !userInitiated()) {
                const text = textOf(message);
                if (!whitelisted(text)) {
                    note('confirm', text || '(空)');
                    return false;
                }
            }
            return orig.apply(this, arguments);
        };
        cleanups.push(() => {
            w.confirm = orig;
        });
    }

    if (typeof w.prompt === 'function') {
        const orig = w.prompt;
        w.prompt = function patchedPrompt(message, defaultValue) {
            if (active() && cfg.native && !userInitiated()) {
                const text = textOf(message);
                if (!whitelisted(text)) {
                    note('prompt', text || '(空)');
                    return null;
                }
            }
            return orig.apply(this, arguments);
        };
        cleanups.push(() => {
            w.prompt = orig;
        });
    }
}

/* ------------------------------------------------------------------ */
/* 3. window.open                                                      */
/* ------------------------------------------------------------------ */

function installWindowOpen() {
    if (typeof globalThis.open !== 'function') return;
    const orig = globalThis.open;
    globalThis.open = function patchedOpen(url) {
        if (active() && cfg.windowOpen && !userInitiated()) {
            const text = typeof url === 'string' ? url : '';
            if (!whitelisted(text)) {
                note('window.open', text || '(空)');
                return null;
            }
        }
        return orig.apply(this, arguments);
    };
    cleanups.push(() => {
        globalThis.open = orig;
    });
}

/* ------------------------------------------------------------------ */
/* 4. 通用弹窗 Popup（callGenericPopup / new Popup().show()）             */
/* ------------------------------------------------------------------ */

function blockedPopupValue(popup, POPUP_TYPE, POPUP_RESULT) {
    const action = cfg.popupAction;
    if (popup?.type === POPUP_TYPE?.CROP) return null;
    if (popup?.type === POPUP_TYPE?.INPUT) {
        if (action === 'confirm') return popup.mainInput?.value ?? '';
        if (action === 'reject') return false;
        return null;
    }
    if (action === 'confirm') return POPUP_RESULT?.AFFIRMATIVE ?? 1;
    if (action === 'reject') return POPUP_RESULT?.NEGATIVE ?? 0;
    return POPUP_RESULT?.CANCELLED ?? null;
}

function forgetPopup(popup, Popup) {
    try {
        const list = Popup?.util?.popups;
        if (Array.isArray(list)) {
            const index = list.indexOf(popup);
            if (index >= 0) list.splice(index, 1);
        }
    } catch { /* ignore */ }
    try {
        if (typeof popup?.onClose === 'function') {
            const result = popup.onClose(popup);
            if (result && typeof result.catch === 'function') result.catch(() => {});
        }
    } catch (err) {
        console.warn('[弹窗屏蔽] onClose 回调出错', err);
    }
}

async function installPopup() {
    let mod;
    try {
        mod = await import('/scripts/popup.js');
    } catch (err) {
        console.warn('[弹窗屏蔽] 无法加载 popup.js，通用弹窗不会被屏蔽', err);
        return;
    }
    const { Popup, POPUP_TYPE, POPUP_RESULT } = mod ?? {};
    if (typeof Popup !== 'function' || typeof Popup.prototype?.show !== 'function') {
        console.warn('[弹窗屏蔽] popup.js 结构不符合预期，跳过通用弹窗拦截');
        return;
    }
    const origShow = Popup.prototype.show;
    Popup.prototype.show = function patchedShow(...args) {
        if (active() && cfg.popup && !userInitiated()) {
            let text = '';
            try {
                text = textOf(this.content) || textOf(this.dlg?.textContent);
            } catch { /* ignore */ }
            if (!whitelisted(text)) {
                note('popup', text || '(空)');
                try {
                    forgetPopup(this, Popup);
                } catch { /* ignore */ }
                return Promise.resolve(blockedPopupValue(this, POPUP_TYPE, POPUP_RESULT));
            }
        }
        return origShow.apply(this, args);
    };
    cleanups.push(() => {
        Popup.prototype.show = origShow;
    });
}

/* ------------------------------------------------------------------ */
/* 5. 其他 <dialog> 弹窗（公告、更新、引导、应用窗口等）                     */
/* ------------------------------------------------------------------ */

function dispatchEscape(dlg) {
    const view = dlg.ownerDocument?.defaultView ?? globalThis;
    let event;
    try {
        event = new view.KeyboardEvent('keydown', {
            key: 'Escape',
            code: 'Escape',
            keyCode: 27,
            which: 27,
            bubbles: true,
            cancelable: true,
            composed: true,
        });
    } catch {
        event = new view.Event('keydown', { bubbles: true, cancelable: true, composed: true });
    }
    if (event.key !== 'Escape') {
        try {
            Object.defineProperty(event, 'key', { get: () => 'Escape' });
        } catch { /* ignore */ }
    }
    if (event.keyCode !== 27) {
        try {
            Object.defineProperty(event, 'keyCode', { get: () => 27 });
        } catch { /* ignore */ }
    }
    if (event.which !== 27) {
        try {
            Object.defineProperty(event, 'which', { get: () => 27 });
        } catch { /* ignore */ }
    }
    try {
        dlg.dispatchEvent(event);
    } catch { /* ignore */ }
}

function shouldDismissDialog(dlg) {
    if (dlg.matches('.popup[data-id]')) return false; // Popup 类，已在 show() 处理
    if (dlg.matches('.luker-image-lightbox')) return false; // 看图灯箱
    if (userInitiated()) return false; // 用户主动点出来的对话框放行
    const isAppWindow = dlg.classList.contains('dw-layer');
    return isAppWindow ? cfg.appWindows : cfg.dialogs;
}

function dismissDialog(dlg, isAppWindow) {
    if (!running || !dlg.isConnected || !dlg.hasAttribute('open')) return;
    const text = textOf(dlg);
    if (whitelisted(text)) return;
    note(isAppWindow ? 'app-window' : 'dialog', text || '(空)');

    const startedAt = Date.now();
    const tick = () => {
        if (!running || !dlg.isConnected || !dlg.hasAttribute('open')) return;
        const elapsed = Date.now() - startedAt;
        if (elapsed < 220) {
            dispatchEscape(dlg);
            schedule(tick, 70);
            return;
        }
        if (elapsed < 520) {
            const button = dlg.querySelector(DIALOG_CLOSE_SELECTOR);
            if (button instanceof HTMLElement) {
                try {
                    button.click();
                } catch { /* ignore */ }
            }
            schedule(tick, 90);
            return;
        }
        try {
            dlg.close?.();
        } catch { /* ignore */ }
        schedule(() => {
            if (!dlg.isConnected) return;
            if (dlg.hasAttribute('open')) {
                try {
                    dlg.close?.();
                } catch { /* ignore */ }
            }
            dlg.remove();
        }, 90);
    };
    tick();
}

function considerDialog(dlg) {
    if (!active() || !dlg || dlg.nodeType !== 1 || dlg.tagName !== 'DIALOG') return;
    if (!shouldDismissDialog(dlg)) return;
    if (pendingDialogs.has(dlg)) return;
    pendingDialogs.add(dlg);
    schedule(() => {
        pendingDialogs.delete(dlg);
        if (!running || !dlg.isConnected || !dlg.hasAttribute('open')) return;
        if (dismissedDialogs.has(dlg)) return;
        if (!shouldDismissDialog(dlg)) return;
        dismissedDialogs.add(dlg);
        dismissDialog(dlg, dlg.classList.contains('dw-layer'));
    }, 30);
}

function installDialogHooks() {
    const proto = globalThis.HTMLDialogElement?.prototype;
    if (proto?.showModal) {
        const origShowModal = proto.showModal;
        proto.showModal = function patchedShowModal(...args) {
            const result = origShowModal.apply(this, args);
            try {
                considerDialog(this);
            } catch { /* ignore */ }
            return result;
        };
        cleanups.push(() => {
            proto.showModal = origShowModal;
        });
    }
    if (proto?.show) {
        const origShow = proto.show;
        proto.show = function patchedShow(...args) {
            const result = origShow.apply(this, args);
            try {
                considerDialog(this);
            } catch { /* ignore */ }
            return result;
        };
        cleanups.push(() => {
            proto.show = origShow;
        });
    }

    if (typeof globalThis.MutationObserver === 'function' && globalThis.document?.body) {
        observer = new MutationObserver((records) => {
            for (const record of records) {
                for (const node of record.addedNodes) {
                    if (node.nodeType !== 1) continue;
                    if (node.tagName === 'DIALOG') {
                        considerDialog(node);
                    } else if (typeof node.querySelectorAll === 'function') {
                        for (const dlg of node.querySelectorAll('dialog')) considerDialog(dlg);
                    }
                }
            }
        });
        observer.observe(globalThis.document.body, { childList: true, subtree: true });
    }

    // 扩展加载前已经打开的弹窗
    for (const dlg of globalThis.document?.querySelectorAll?.('dialog[open]') ?? []) {
        considerDialog(dlg);
    }
}

/* ------------------------------------------------------------------ */
/* 6. 样式（隐藏残留的 toast 容器）                                       */
/* ------------------------------------------------------------------ */

function installStyle() {
    let el = globalThis.document.createElement('style');
    el.id = 'lpb-style';
    el.textContent = '#toast-container{display:none!important}';
    globalThis.document.head.append(el);
    styleEl = el;
    styleEl.disabled = !(active() && cfg.toast);
}

/* ------------------------------------------------------------------ */
/* 设置面板                                                              */
/* ------------------------------------------------------------------ */

function buildCheckbox(parent, key, labelText) {
    const label = globalThis.document.createElement('label');
    label.className = 'checkbox_label';
    const box = globalThis.document.createElement('input');
    box.type = 'checkbox';
    box.name = key;
    box.checked = Boolean(cfg[key]);
    box.addEventListener('change', () => {
        commit({ [key]: box.checked });
    });
    label.append(box, globalThis.document.createTextNode(labelText));
    parent.append(label);
    controls[key] = box;
}

function mountPanel() {
    const doc = globalThis.document;
    if (panel?.isConnected) return;
    const host = doc.getElementById('extensions_settings2') || doc.getElementById('extensions_settings');
    if (!host) {
        if (panelRetries++ < 15) schedule(mountPanel, 400);
        return;
    }

    panel = doc.createElement('details');
    panel.id = 'lpb-settings';
    panel.style.cssText = 'margin-block:10px;padding-inline:6px';

    const summary = doc.createElement('summary');
    summary.textContent = '弹窗屏蔽';
    summary.style.cssText = 'cursor:pointer;font-weight:600';
    panel.append(summary);

    statusEl = doc.createElement('div');
    statusEl.style.cssText = 'font-size:.9em;margin:6px 0;opacity:.85';
    panel.append(statusEl);

    const fields = doc.createElement('div');
    fields.style.cssText = 'display:grid;gap:6px;padding-block:6px';

    buildCheckbox(fields, 'enabled', '启用弹窗屏蔽（总开关）');
    buildCheckbox(fields, 'onlyAuto', '只拦自动弹窗（点击触发的确认框、设置面板放行）');
    buildCheckbox(fields, 'toast', '屏蔽提示通知（toast 浮条）');
    buildCheckbox(fields, 'popup', '屏蔽通用弹窗（确认 / 信息 / 输入框）');

    const actionRow = doc.createElement('label');
    actionRow.className = 'checkbox_label';
    actionRow.append(doc.createTextNode('通用弹窗被屏蔽时：'));
    const select = doc.createElement('select');
    for (const [value, text] of [
        ['cancel', '自动取消（推荐）'],
        ['confirm', '自动确定'],
        ['reject', '自动否定'],
    ]) {
        const option = doc.createElement('option');
        option.value = value;
        option.textContent = text;
        select.append(option);
    }
    select.value = cfg.popupAction;
    select.addEventListener('change', () => {
        commit({ popupAction: select.value });
    });
    actionRow.append(select);
    fields.append(actionRow);

    buildCheckbox(fields, 'native', '屏蔽原生 alert / confirm / prompt');
    buildCheckbox(fields, 'dialogs', '屏蔽其他网页对话框（公告、更新、引导等）');
    buildCheckbox(fields, 'appWindows', '屏蔽应用窗口（LukerWindow）');
    buildCheckbox(fields, 'windowOpen', '屏蔽 window.open 新窗口 / 新标签页');

    const wlLabel = doc.createElement('label');
    wlLabel.style.cssText = 'display:grid;gap:4px';
    wlLabel.append(doc.createTextNode('白名单关键词（每行一个，弹窗文字包含任一关键词时放行）'));
    const textarea = doc.createElement('textarea');
    textarea.rows = 3;
    textarea.style.cssText = 'width:100%;box-sizing:border-box;resize:vertical';
    textarea.placeholder = '例如：删除确认\n扩展更新';
    textarea.value = cfg.whitelist || '';
    textarea.addEventListener('change', () => {
        commit({ whitelist: textarea.value });
    });
    wlLabel.append(textarea);
    fields.append(wlLabel);

    panel.append(fields);

    const help = doc.createElement('small');
    help.textContent =
        '默认只拦自动弹出的公告、更新提示、通知权限、性能告警等；你自己点击触发的确认框、输入框、扩展面板会正常放行，不会把界面点不动。取消勾选「只拦自动弹窗」后连点击触发的也一并拦截（按上面选的方式返回，默认「自动取消」）。也可在控制台调用 window.LukerPopupBlocker。';
    panel.append(help);

    const footer = doc.createElement('div');
    footer.style.cssText = 'margin-top:6px';
    const clearButton = doc.createElement('button');
    clearButton.type = 'button';
    clearButton.className = 'menu_button';
    clearButton.textContent = '清空记录';
    clearButton.addEventListener('click', () => {
        state.count = 0;
        state.records = [];
        refreshStatus();
    });
    footer.append(clearButton);
    panel.append(footer);

    host.append(panel);
    controls.popupAction = select;
    controls.whitelist = textarea;
    refreshStatus();
}

function syncControls() {
    for (const key of BOOLEAN_KEYS) {
        const box = controls[key];
        if (box && box.checked !== Boolean(cfg[key])) box.checked = Boolean(cfg[key]);
    }
    if (controls.popupAction && controls.popupAction.value !== cfg.popupAction) {
        controls.popupAction.value = cfg.popupAction;
    }
    if (controls.whitelist && globalThis.document.activeElement !== controls.whitelist && controls.whitelist.value !== (cfg.whitelist || '')) {
        controls.whitelist.value = cfg.whitelist || '';
    }
}

function refreshStatus() {
    if (!statusEl) return;
    const last = state.records[0];
    statusEl.textContent = state.count
        ? `已屏蔽 ${state.count} 次${last ? ` · 最近：${last.type}「${clip(last.text, 48)}」` : ''}`
        : '尚未屏蔽任何弹窗。';
}

/* ------------------------------------------------------------------ */
/* 生命周期                                                              */
/* ------------------------------------------------------------------ */

function apiFactory() {
    return {
        version: VERSION,
        ready: null,
        get config() {
            return { ...cfg };
        },
        update(patch) {
            commit(patch && typeof patch === 'object' ? patch : {});
            return { ...cfg };
        },
        stats() {
            return { count: state.count, records: state.records.map((item) => ({ ...item })) };
        },
        clearStats() {
            state.count = 0;
            state.records = [];
            refreshStatus();
        },
    };
}

async function start() {
    if (running) return;
    running = true;
    started = true;
    cfg = readConfig();

    for (const type of GESTURE_EVENTS) {
        const handler = noteGesture;
        try {
            globalThis.addEventListener?.(type, handler, { capture: true, passive: true });
            cleanups.push(() => globalThis.removeEventListener?.(type, handler, { capture: true }));
        } catch { /* ignore */ }
    }

    installStyle();
    installNative();
    installWindowOpen();
    installDialogHooks();

    const api = apiFactory();
    api.ready = (async () => {
        try {
            await installToast();
        } catch (err) {
            console.warn('[弹窗屏蔽] 接管提示通知失败', err);
        }
        try {
            await installPopup();
        } catch (err) {
            console.warn('[弹窗屏蔽] 接管通用弹窗失败', err);
        }
        if (running) applyConfig();
    })();
    globalThis.LukerPopupBlocker = api;

    mountPanel();
    applyConfig();
    await api.ready;
}

function stop() {
    if (!running) return;
    running = false;

    for (const id of pendingTimers) clearTimeout(id);
    pendingTimers.clear();

    try {
        observer?.disconnect();
    } catch { /* ignore */ }
    observer = null;

    for (const restore of cleanups.reverse()) {
        try {
            restore();
        } catch (err) {
            console.warn('[弹窗屏蔽] 还原钩子失败', err);
        }
    }
    cleanups.length = 0;

    try {
        styleEl?.remove();
    } catch { /* ignore */ }
    styleEl = null;
    toastrRef = null;

    try {
        panel?.remove();
    } catch { /* ignore */ }
    panel = null;
    statusEl = null;
    panelRetries = 0;
    for (const key of Object.keys(controls)) delete controls[key];

    if (globalThis.LukerPopupBlocker) delete globalThis.LukerPopupBlocker;
    state.count = 0;
    state.records = [];
    started = false;
}

export function onActivate() {
    if (!started) {
        void start();
        return;
    }
    cfg = readConfig();
    applyConfig();
}

export function onDisable() {
    stop();
}

// 顶层立即开始拦截（此时 ctx 已就绪；若读取失败则使用默认配置，onActivate 会再次同步）
if (globalThis.document) {
    try {
        void start();
    } catch (err) {
        console.warn('[弹窗屏蔽] 启动失败', err);
    }
}
